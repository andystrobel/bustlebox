// Voice settings and keys: defaults, provider, key check before saving (docs/voice.md).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "../src/db/database.ts";
import type { VoiceProvider } from "../src/protocol.ts";
import { VoiceService, type KeyStore } from "../src/voice.ts";
import { RealtimeError } from "../src/voice-realtime.ts";

let ok = true;
const check = (name: string, pass: boolean, detail = "") => {
  ok &&= pass;
  console.log(`[${pass ? "PASS" : "FAIL"}] ${name}${detail ? `: ${detail}` : ""}`);
};
const db = new Database(mkdtempSync(join(tmpdir(), "bb-voiceset-")), "v.db");
const store = new Map<VoiceProvider, string>();
const keys: KeyStore = {
  has: (p) => store.has(p),
  get: (p) => store.get(p)!,
  set: (p, k) => void store.set(p, k),
  delete: (p) => void store.delete(p),
};
// Fake provider: "good" works, "norealtime" lacks realtime models, "broke" has no credit, everything else is rejected.
const fakeFetch = (async (_url: string, init?: RequestInit) => {
  const auth = String((init?.headers as Record<string, string>).authorization);
  const key = auth.replace("Bearer ", "");
  if (key === "offline-key-123") throw new TypeError("fetch failed");
  if (key.startsWith("good")) return new Response(JSON.stringify({ data: [{ id: "gpt-4o" }, { id: "gpt-realtime-2" }] }), { status: 200 });
  if (key.startsWith("norealtime")) return new Response(JSON.stringify({ data: [{ id: "gpt-4o" }] }), { status: 200 });
  if (key.startsWith("broke")) return new Response("{}", { status: 429 });
  return new Response("{}", { status: 401 });
}) as typeof fetch;
const voice = new VoiceService(db, keys, fakeFetch);

const first = voice.settings();
check("on by default, OpenAI, not configured", first.enabled && first.provider === "openai" && !first.configured && !first.keys.openai && !first.keys.xai);

// Vocabulary: empty at first, stored cleaned (trimmed, no duplicates, nothing empty or too long).
check("vocabulary empty by default", Array.isArray(first.terms) && first.terms.length === 0);
const withTerms = voice.update({ terms: [" Juno ", "juno", "", "MVP", "x".repeat(51), "Checkout-Redesign"] });
check("vocabulary stored cleaned", JSON.stringify(withTerms.terms) === JSON.stringify(["Juno", "MVP", "Checkout-Redesign"]), JSON.stringify(withTerms.terms));
check("vocabulary survives a reload", JSON.stringify(new VoiceService(db, keys, fakeFetch).settings().terms) === JSON.stringify(["Juno", "MVP", "Checkout-Redesign"]));
check("other settings leave the vocabulary alone", voice.update({ enabled: true }).terms.length === 3);
db.setSetting("voice_terms", "kaputt");
check("a broken stored list reads as empty", voice.settings().terms.length === 0);
voice.update({ terms: [] });

let error: unknown;
await voice.saveKey("openai", "wrong-key-123").catch((e) => (error = e));
check("an invalid key is refused and not stored", (error as { check?: { reason?: string } })?.check?.reason === "invalid" && !store.has("openai"));
error = undefined;
await voice.saveKey("openai", "norealtime-key").catch((e) => (error = e));
check("a key without realtime models is refused", (error as { check?: { reason?: string } })?.check?.reason === "no_realtime" && !store.has("openai"));
error = undefined;
await voice.saveKey("openai", "broke-key-1234").catch((e) => (error = e));
check("no credit is reported as quota", (error as { check?: { reason?: string } })?.check?.reason === "quota");
error = undefined;
await voice.saveKey("openai", "offline-key-123").catch((e) => (error = e));
check("unreachable provider is reported", (error as { check?: { reason?: string } })?.check?.reason === "unreachable");

const saved = await voice.saveKey("openai", "  good-openai-key  ");
check("a working key is stored, trimmed", saved.configured && store.get("openai") === "good-openai-key");
check("the settings never contain the key", !JSON.stringify(saved).includes("good-openai-key"));
check("stored key checks fine", (await voice.check("openai")).ok);

const switched = voice.update({ provider: "xai" });
check("switching to xAI: not configured", switched.provider === "xai" && !switched.configured && switched.keys.openai);
await voice.saveKey("xai", "good-xai-key");
check("xAI key: configured", voice.settings().configured);

const off = voice.update({ enabled: false });
check("can be turned off; keys stay", !off.enabled && off.keys.openai && off.keys.xai);
check("off survives a reload", !new VoiceService(db, keys, fakeFetch).settings().enabled);

const removed = voice.deleteKey("xai");
check("removing a key", !removed.keys.xai && !removed.configured && removed.keys.openai);
check("checking a missing key fails cleanly", (await voice.check("xai")).reason === "invalid");
// Starting a call: errors come back as codes the app can show.
const agent = db.insertAgent({
  name: "Juno", avatar: null, systemPrompt: "Du bist Juno, ruhig und genau.", runtime: "claude", model: null, effort: null, responseStyle: "normal",
  responseLanguage: null, followupMode: "steer", permissionMode: "auto", allowedTools: [], hostId: "h1", accessProfileId: null,
});
const project = db.insertProject({ agentId: agent.id, title: "Rechnungen", kind: "project", folder: null });
const code = async (fn: () => Promise<unknown>) => fn().then(() => "ok", (e: { code?: string }) => e.code ?? String(e));
voice.update({ enabled: true, provider: "xai" });
check("no key for the chosen provider", (await code(() => voice.startCall({ projectId: project.id, userName: "Sam", language: "de" }))) === "voice_not_configured");
voice.update({ provider: "openai" });
voice.mint = async () => {
  throw new RealtimeError("quota", 429);
};
check("provider without credit", (await code(() => voice.startCall({ projectId: project.id, userName: "Sam", language: "de" }))) === "provider_quota");
check("a failed start leaves no call behind", db.listVoiceSessions(project.id).length === 0);
voice.mint = async (provider) => ({ provider, model: "m", url: "wss://x", protocols: ["t"], expiresAt: Date.now() + 60_000 });
const start = await voice.startCall({ projectId: project.id, userName: "Sam", language: "de" });
const instructions = (start.config as { session: { instructions: string } }).session.instructions;
check("call is recorded", db.activeVoiceSession(project.id)?.id === start.session.id);
check("persona, project and user are in the instructions", /Juno/.test(instructions) && /ruhig und genau/.test(instructions) && /Rechnungen/.test(instructions) && /Sam/.test(instructions));
check("tools for the bridge are configured", JSON.stringify(start.config).includes("give_task"));
// A call left open (reload, app quit) is taken over by the next start.
const again = await voice.startCall({ projectId: project.id, userName: "Sam", language: "de" });
check("second call takes over the left-open one", again.ended?.id === start.session.id && db.getVoiceSession(start.session.id)!.endedAt !== null && db.activeVoiceSession(project.id)?.id === again.session.id);
db.endVoiceSession(again.session.id);
// Minting fails: no call is left behind.
const mint = voice.mint;
voice.mint = async () => {
  throw new Error("down");
};
await code(() => voice.startCall({ projectId: project.id, userName: "Sam", language: "de" }));
check("a failed start leaves no running call", db.activeVoiceSession(project.id) === undefined && db.listVoiceSessions(project.id).length === 2);
voice.mint = mint;
// Provider per agent (docs/voice.md, "Provider per agent"): own choice with a key, else the default.
const fakeMint = async (provider: VoiceProvider) => ({ provider, model: "m", url: "wss://x", protocols: ["t"], expiresAt: Date.now() + 60_000 });
voice.mint = fakeMint;
const callWith = async () => {
  const s = await voice.startCall({ projectId: project.id, userName: "Sam", language: "de" });
  db.endVoiceSession(s.session.id);
  return s.session.provider;
};
check("an agent without its own provider uses the default", (await callWith()) === "openai");
db.updateAgent(agent.id, { voiceProvider: "xai" });
check("own provider survives a reload", db.getAgent(agent.id)!.voiceProvider === "xai");
check("own provider without a key falls back to the default", (await callWith()) === "openai");
await voice.saveKey("xai", "good-xai-key");
check("own provider with a key is used", (await callWith()) === "xai");
check("the default stays as it was", voice.settings().provider === "openai");
db.updateAgent(agent.id, { voiceProvider: null });
check("back to the default", (await callWith()) === "openai");
voice.mint = mint;
// Dictation recognition: OpenAI by default, the device's own on request.
check("dictation defaults to OpenAI through the hub", voice.settings().dictationEngine === "openai" && voice.settings().dictation);
const sys = voice.update({ dictationEngine: "system" });
check("system recognition: the hub does not transcribe", sys.dictationEngine === "system" && !sys.dictation && sys.dictationEnabled);
check("the choice survives a reload", new VoiceService(db, keys, fakeFetch).settings().dictationEngine === "system");
voice.update({ dictationEngine: "openai" });
voice.update({ enabled: false });
check("voice mode off", (await code(() => voice.startCall({ projectId: project.id, userName: "Sam", language: "de" }))) === "voice_disabled");
check("unknown project", (await code(() => voice.startCall({ projectId: "nope", userName: null, language: "de" }))) === "project_not_found");
db.close();
if (!ok) process.exit(1);

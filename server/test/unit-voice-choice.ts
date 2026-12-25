// Voice and speaking speed per agent (docs/voice.md, "Voices"): defaults, storage, clamping.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "../src/db/database.ts";
import { isValidVoice, PROVIDERS, sessionUpdate, voiceFor, voiceInstructions, voicesForNewAgent, withAllVoices } from "../src/voice-realtime.ts";

let ok = true;
const check = (name: string, pass: boolean, detail = "") => {
  ok &&= pass;
  console.log(`[${pass ? "PASS" : "FAIL"}] ${name}${detail ? `: ${detail}` : ""}`);
};

// Defaults: new agents get the voice the fewest agents use, so the first ones all differ.
const agents: Array<{ id: string; voices: ReturnType<typeof voicesForNewAgent> }> = [];
for (let i = 0; i < 5; i++) agents.push({ id: `a${i}`, voices: voicesForNewAgent(agents) });
const openai = agents.map((a) => a.voices.openai!.voice);
const xai = agents.map((a) => a.voices.xai!.voice);
check("five new agents, five OpenAI voices", new Set(openai).size === 5, openai.join(","));
check("five new agents, five xAI voices", new Set(xai).size === 5, xai.join(","));
check("new agents speak at normal speed", agents.every((a) => a.voices.openai!.speed === 1 && a.voices.xai!.speed === 1));

// Agents without a stored voice: derived from the id, stable, valid.
const derived = voiceFor("xai", null, "agent-42");
check("derived voice is stable", voiceFor("xai", undefined, "agent-42").voice === derived.voice && PROVIDERS.xai.voices.includes(derived.voice), derived.voice);
const spread = new Set(["a", "b", "c", "d", "e", "f", "g", "h"].map((id) => voiceFor("openai", null, id).voice));
check("derived voices differ between agents", spread.size >= 3, [...spread].join(","));

// Clamping and validation.
check("a voice of the other provider falls back", PROVIDERS.xai.voices.includes(voiceFor("xai", { voice: "marin", speed: 1 }, "x").voice));
check("speed is clamped to the provider", voiceFor("xai", { voice: "eve", speed: 0.3 }).speed === 0.7 && voiceFor("openai", { voice: "marin", speed: 3 }).speed === 1.5);
check("speed is rounded", voiceFor("openai", { voice: "marin", speed: 1.1500000000000001 }).speed === 1.15);
check("validation accepts a valid choice", isValidVoice("openai", { voice: "cedar", speed: 1.2 }));
check("validation refuses a foreign voice", !isValidVoice("xai", { voice: "cedar", speed: 1 }));
check("validation refuses a speed out of range", !isValidVoice("xai", { voice: "eve", speed: 0.5 }));

// Filling in: only what is missing, the rest stays.
const filled = withAllVoices({ id: "z", voices: { openai: { voice: "ash", speed: 1.3 } } });
check("missing providers are filled in", filled?.openai?.voice === "ash" && filled.openai.speed === 1.3 && !!filled.xai);
check(
  "nothing missing, nothing to do",
  withAllVoices({ id: "z", voices: { openai: { voice: "ash", speed: 1 }, xai: { voice: "rex", speed: 1 }, "openai-live": { voice: "juni", speed: 1 }, gemini: { voice: "Kore", speed: 1 } } }) === null,
);
check("GPT-Live and Gemini get a voice too", !!filled?.["openai-live"] && PROVIDERS["openai-live"].voices.includes(filled["openai-live"].voice) && !!filled?.gemini);
const relayed = sessionUpdate("openai-live", { instructions: "x", voice: { voice: "nuri", speed: 1.1 }, language: "de" }) as any;
check("relayed providers get the neutral config", relayed.session.voice === "nuri" && relayed.session.speed === 1.1 && Array.isArray(relayed.session.tools));

// Into the session config of both providers.
const o = sessionUpdate("openai", { instructions: "x", voice: { voice: "cedar", speed: 1.25 }, language: "de" }) as any;
check("OpenAI config carries voice and speed", o.session.audio.output.voice === "cedar" && o.session.audio.output.speed === 1.25);
const x = sessionUpdate("xai", { instructions: "x", voice: { voice: "rex", speed: 0.8 }, language: "de" }) as any;
check("xAI config carries voice and speed", x.session.voice === "rex" && x.session.audio.output.speed === 0.8);
check("xAI waits 800 ms of silence before ending the turn", x.session.turn_detection.silence_duration_ms === 800 && x.session.turn_detection.threshold === 0.85);
check("without terms no recognition hints", x.session.audio.input.transcription.keyterms === undefined && o.session.audio.input.transcription.prompt === undefined);
const terms = ["Juno", "juno", " ", "Sam", "x".repeat(51), "Checkout-Redesign"];
const xt = sessionUpdate("xai", { instructions: "x", voice: { voice: "rex", speed: 1 }, language: "de", terms }) as any;
check("xAI gets the names as keyterms (unique, within limits)", JSON.stringify(xt.session.audio.input.transcription.keyterms) === JSON.stringify(["Juno", "Sam", "Checkout-Redesign"]), JSON.stringify(xt.session.audio.input.transcription));
const ot = sessionUpdate("openai", { instructions: "x", voice: { voice: "cedar", speed: 1 }, language: "de", terms }) as any;
const agentForPrompt = { name: "Juno", systemPrompt: "", responseLanguage: "de" } as any;
const withVocab = voiceInstructions({ agent: agentForPrompt, project: { title: "P", instructions: "" }, userName: "Sam", language: "de", summary: null, terms: ["MVP", "Postgres"] });
check("the voice's instructions name the vocabulary (for providers without a recognition field)", /Words the user uses \(names and terms\): MVP, Postgres\./.test(withVocab));
check("no vocabulary, no line", !/Words the user uses/.test(voiceInstructions({ agent: agentForPrompt, project: { title: "P", instructions: "" }, userName: null, language: "de", summary: null })));
check("the voice hands memory and instruction requests to the work session", /remember something.*call give_task/.test(withVocab) && /Never say that you cannot remember/.test(withVocab));
check("OpenAI gets the names as transcription prompt", ot.session.audio.input.transcription.prompt === "Names: Juno, Sam, Checkout-Redesign.");

// Storage: round trip, and older agents (before the column) read as empty.
const db = new Database(mkdtempSync(join(tmpdir(), "bb-voice-choice-")), "v.db");
const base = {
  name: "Juno", avatar: null, systemPrompt: "", runtime: "claude", model: null, effort: null, responseStyle: "normal",
  responseLanguage: null, followupMode: "steer", permissionMode: "auto", allowedTools: [], hostId: "h1", accessProfileId: null,
} as const;
const plain = db.insertAgent(base);
check("an agent without voices stores an empty map", JSON.stringify(db.getAgent(plain.id)!.voices) === "{}");
const voiced = db.insertAgent({ ...base, name: "Ivy", voices: { openai: { voice: "sage", speed: 1.1 } } });
db.updateAgent(voiced.id, { voices: { ...voiced.voices, xai: { voice: "leo", speed: 0.9 } } });
const back = db.getAgent(voiced.id)!.voices;
check("voices round trip", back.openai?.voice === "sage" && back.openai.speed === 1.1 && back.xai?.voice === "leo" && back.xai.speed === 0.9, JSON.stringify(back));

check("GPT-Live defaults follow the app language", ["juni", "nuri"].includes(voiceFor("openai-live", null, "x", "de").voice) && ["marin", "gleam", "halo", "meridian"].includes(voiceFor("openai-live", null, "x", "en").voice));
check("other providers ignore the language", voiceFor("xai", null, "agent-42", "de").voice === voiceFor("xai", null, "agent-42", "en").voice);

console.log(ok ? "ALL PASS" : "SOME FAILED");
process.exit(ok ? 0 : 1);

// Call timeline (docs/voice.md, "Call timeline"): types only, repeats folded.
// Usage: node_modules/.bin/tsx test/unit-voice-trace.ts
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { enableCallTrace, endCallTrace, geminiLabel, traceCall } from "../src/voice-trace.ts";

let ok = true;
const check = (name: string, pass: boolean, detail = "") => {
  ok &&= pass;
  console.log(`[${pass ? "PASS" : "FAIL"}] ${name}${detail ? `: ${detail}` : ""}`);
};

check("gemini label: keys, no content", geminiLabel({ serverContent: { modelTurn: { parts: [{ text: "secret" }] }, outputTranscription: { text: "secret" } } }) === "serverContent:modelTurn");
check("gemini label: transcription only is empty", geminiLabel({ serverContent: { inputTranscription: { text: "hi" } } }) === "");
check("gemini label: tool call names", geminiLabel({ toolCall: { functionCalls: [{ name: "give_task", args: { task: "secret" } }] } }) === "toolCall:give_task");
check("gemini label: several flags sorted", geminiLabel({ serverContent: { turnComplete: true, generationComplete: true } }) === "serverContent:generationComplete+turnComplete");

const dir = mkdtempSync(join(tmpdir(), "bb-trace-"));
enableCallTrace(dir);
traceCall("c1", "bridge", "report done");
traceCall("c1", "provider", "serverContent:modelTurn");
traceCall("c1", "provider", "serverContent:modelTurn");
traceCall("c1", "provider", "serverContent:modelTurn");
traceCall("c1", "provider", "serverContent:turnComplete");
traceCall("c1", "app", "response.nudge");
endCallTrace("c1");
await new Promise((r) => setTimeout(r, 100));
const lines = readFileSync(join(dir, "logs", "voice-calls.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { t: string; call: string; src: string; ev: string });
const events = lines.map((l) => `${l.src}:${l.ev}`);
check(
  "timeline: one line per change, repeats counted",
  JSON.stringify(events) === JSON.stringify(["bridge:report done", "provider:serverContent:modelTurn", "provider:serverContent:modelTurn ×3 last", "provider:serverContent:turnComplete", "app:response.nudge"]),
  events.join(" | "),
);
check("timeline: every line has a time and the call", lines.every((l) => !Number.isNaN(Date.parse(l.t)) && l.call === "c1"));
rmSync(dir, { recursive: true, force: true });

process.exit(ok ? 0 : 1);

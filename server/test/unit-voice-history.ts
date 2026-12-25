// What the voice knows at the start of a call (docs/voice.md, "Persona"): earlier calls and
// the chat messages the project summary does not cover yet.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "../src/db/database.ts";
import { voiceHistory } from "../src/voice.ts";
import { voiceInstructions } from "../src/voice-realtime.ts";

let ok = true;
const check = (name: string, pass: boolean, detail = "") => {
  ok &&= pass;
  console.log(`[${pass ? "PASS" : "FAIL"}] ${name}${detail ? `: ${detail}` : ""}`);
};
const db = new Database(mkdtempSync(join(tmpdir(), "bb-voice-history-")), "v.db");
const agentInput = {
  name: "Juno", avatar: null, systemPrompt: "", runtime: "claude", model: null, effort: null, responseStyle: "normal",
  responseLanguage: null, followupMode: "steer", permissionMode: "auto", allowedTools: [], hostId: "h1", accessProfileId: null,
} as const;
const agent = db.insertAgent(agentInput);
const other = db.insertAgent({ ...agentInput, name: "Ivy" });
const project = db.insertProject({ agentId: agent.id, title: "Urlaub", kind: "project", folder: null });
const base = { projectId: project.id, attachments: [], mentions: [], mode: null, delivery: null, streaming: false, model: null } as const;

check("a new project has no history", voiceHistory(db, project.id, agent.id) === "");

// An earlier call without summary: what was said.
const first = db.insertVoiceSession({ projectId: project.id, agentId: agent.id, provider: "openai" });
db.insertMessage({ ...base, role: "user", agentId: null, voiceSessionId: first.id, parts: [{ type: "voice", speaker: "user", text: "Ich will im Mai nach Lissabon." } as never] });
db.insertMessage({ ...base, role: "agent", agentId: agent.id, voiceSessionId: first.id, parts: [{ type: "voice", speaker: "agent", text: "Lissabon im Mai, notiert." } as never] });
db.endVoiceSession(first.id);
// A second call with a summary.
const second = db.insertVoiceSession({ projectId: project.id, agentId: agent.id, provider: "openai" });
db.endVoiceSession(second.id, "Hotel in der Alfama gesucht, drei Vorschläge.");
// A call with another agent does not belong to this one.
const foreign = db.insertVoiceSession({ projectId: project.id, agentId: other.id, provider: "openai" });
db.endVoiceSession(foreign.id, "Geheimes von Ivy.");

let history = voiceHistory(db, project.id, agent.id);
check("an earlier call without summary brings what was said", /User: Ich will im Mai nach Lissabon\./.test(history) && /You: Lissabon im Mai/.test(history), history);
check("an earlier call with summary brings the summary", /Hotel in der Alfama/.test(history));
check("calls of other agents stay out", !/Geheimes von Ivy/.test(history));
check("the call's own transcript lines are not repeated as chat", !/\(chat\): Ich will im Mai/.test(history));

// Chat: only what the summary does not cover yet.
const old = db.insertMessage({ ...base, role: "user", agentId: null, parts: [{ type: "text", text: "Alte Nachricht vor der Zusammenfassung" }], createdAt: Date.now() - 60_000 });
db.setSummary(project.id, "Zusammenfassung", old.createdAt);
db.insertMessage({ ...base, role: "user", agentId: null, parts: [{ type: "text", text: "Budget sind 1500 Euro." }] });
db.insertMessage({ ...base, role: "agent", agentId: agent.id, parts: [{ type: "text", text: "Dann passt das Hotel Solar." }] });
db.insertMessage({ ...base, role: "user", agentId: null, parts: [{ type: "text", text: "x".repeat(2000) }] });
history = voiceHistory(db, project.id, agent.id);
check("chat after the summary is included", /User \(chat\): Budget sind 1500 Euro\./.test(history) && /You \(chat\): Dann passt das Hotel Solar\./.test(history), history.slice(-300));
check("chat the summary covers stays out", !/Alte Nachricht/.test(history));
check("long chat messages are cut", !history.includes("x".repeat(600)) && history.includes("x".repeat(500)));
check("calls come before the chat", history.indexOf("Alfama") < history.indexOf("Budget"));

const instructions = voiceInstructions({ agent, project: { title: "Urlaub", instructions: "" }, userName: "Sam", language: "de", summary: null, history });
check("the instructions carry the history", /What you and the user said recently[\s\S]*Budget sind 1500 Euro/.test(instructions));
check("the voice asks its work session instead of saying it does not know", /refers to something earlier that is not above, call give_task/.test(instructions) && /never ask the user to send it again/.test(instructions));
check("the voice knows [Chat] messages", /Messages starting with \[Chat\]/.test(instructions));
check("no history, no section", !/What you and the user said recently/.test(voiceInstructions({ agent, project: { title: "Urlaub", instructions: "" }, userName: null, language: "de", summary: null })));

console.log(ok ? "ALL PASS" : "SOME FAILED");
process.exit(ok ? 0 : 1);
